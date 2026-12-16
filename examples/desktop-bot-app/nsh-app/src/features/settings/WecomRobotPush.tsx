import { signal, Text, View } from "nsh";
import { WECOM_ROBOT_LINK_ORIGINS } from "../../../../src/bridge/domains/wecom-robot.ts";
import { bridge, toBridgeCallError } from "../../bridge.ts";
import { t } from "../../i18n.ts";
import { openAllowedExternalUrl } from "../../links.ts";
import {
  clearWecomRobotAuth,
  reloadImPushView,
  reloadWecomRobotView,
  wecomRobotAuth,
  wecomRobotView,
} from "../../store.ts";
import { Badge, Button, DropdownMenu, DropdownMenuItem, Icon, QrCode, Spinner } from "../../ui/index.ts";
import { ImNeedsAdminGuidance } from "./ImNeedsAdminGuidance.tsx";
import { ErrorText } from "./SettingsLayout.tsx";

const busy = signal(false);
const failure = signal<string | null>(null);

async function run(work: () => Promise<unknown>): Promise<void> {
  if (busy()) return;
  busy.set(true);
  failure.set(null);
  try {
    await work();
  } catch (error) {
    failure.set(toBridgeCallError(error).message);
  } finally {
    busy.set(false);
    reloadWecomRobotView();
    reloadImPushView();
  }
}

const connect = () => {
  clearWecomRobotAuth();
  void run(() => bridge.call("wecomRobot.connect", undefined));
};
const probe = () => {
  clearWecomRobotAuth();
  void run(() => bridge.call("wecomRobot.probe", undefined));
};
const cancel = () => void run(() => bridge.call("wecomRobot.cancel", undefined));
const disconnect = () => void run(() => bridge.call("wecomRobot.disconnect", undefined));

const state = () => wecomRobotView()?.state ?? "none";

/** Status badges on the WeCom intelligent robot row: unverified (R7), waiting for first DM, needs_admin, or used elsewhere. */
export function WecomRobotBadges() {
  return (
    <View class="flex-row items-center gap-2">
      <If when={state() === "needs_admin"}>
        <Badge testID="wecom-robot-needs-admin" variant="warning">{t("cli.needsAdmin")}</Badge>
      </If>
      <If when={state() === "unverified"}>
        <Badge testID="wecom-robot-unverified" variant="warning">{t("wecomRobot.unverified")}</Badge>
      </If>
      <If when={state() === "waiting_hello"}>
        <Badge testID="wecom-robot-waiting-hello" variant="warning">{t("wecomRobot.sayHello")}</Badge>
      </If>
      <If when={state() === "used_elsewhere"}>
        <Badge testID="wecom-robot-used-elsewhere" variant="warning">{t("wecomRobot.usedElsewhere")}</Badge>
      </If>
    </View>
  );
}

/** Primary action and overflow menu on the WeCom intelligent robot row (#3223 Stage A). */
export function WecomRobotAction() {
  return (
    <View class="flex-row items-center gap-2">
      <If when={state() === "none" || state() === "expired"}>
        <Button testID="wecom-robot-connect" variant="outline" size="sm" loading={busy()} onPress={connect}>
          {t(state() === "expired" ? "wechat.reconnect" : "notify.phoneConnect")}
        </Button>
      </If>
      <If when={state() === "needs_admin"}>
        <Button testID="wecom-robot-retry" variant="outline" size="sm" loading={busy()} onPress={connect}>
          {t("common.retry")}
        </Button>
      </If>
      <If when={state() === "unverified"}>
        <Button testID="wecom-robot-retry" variant="outline" size="sm" loading={busy()} onPress={probe}>
          {t("common.retry")}
        </Button>
      </If>
      <If when={state() === "used_elsewhere"}>
        <Button testID="wecom-robot-reconnect" variant="outline" size="sm" loading={busy()} onPress={probe}>
          {t("wechat.reconnect")}
        </Button>
      </If>
      <If when={state() === "unverified" || state() === "waiting_hello" || state() === "connected" || state() === "used_elsewhere"}>
        <DropdownMenu
          testID="wecom-robot-more-menu"
          align="end"
          trigger={
            <Button variant="ghost" testID="wecom-robot-more" size="icon-sm" loading={busy()} accessibilityLabel={t("watch.more")}>
              <Icon name="ellipsis" />
            </Button>
          }
        >
          <DropdownMenuItem testID="wecom-robot-disconnect" onSelect={disconnect}>
            {t("drive.disconnect")}
          </DropdownMenuItem>
        </DropdownMenu>
      </If>
    </View>
  );
}

/** Inline QR authorization panel, `needs_admin` dual guidance, `used_elsewhere` notice, and error line for WeCom robot. */
export function WecomRobotSignIn() {
  const auth = () => wecomRobotView()?.auth;
  const challenge = () => {
    const current = auth();
    return current?.state === "challenge" ? current : null;
  };
  const failed = () => {
    const last = wecomRobotAuth();
    if (failure() !== null) return failure();
    return state() !== "signing_in" && state() !== "needs_admin" && last?.state === "failed"
      ? t(`wecomRobot.failed.${last.code}`)
      : null;
  };
  return (
    <View>
      <If when={state() === "signing_in"}>
        <View testID="wecom-robot-signin" class="ml-14 flex-row flex-wrap items-center gap-4 rounded-lg bg-muted p-4">
          <If when={challenge()} else={<Spinner />}>
            {(item) => (
              <QrCode
                testID="wecom-robot-signin-qr"
                text={item().qrUrl}
                moduleSize={3}
                accessibilityLabel={t("wecomRobot.scan")}
              />
            )}
          </If>
          <View class="flex-1 min-w-48 gap-2">
            <Text role="header" accessibilityLevel={3} class="text-sm font-semibold text-foreground">
              {t(auth()?.state === "verifying"
                ? "wecomRobot.verifying"
                : challenge() !== null
                  ? "wecomRobot.scan"
                  : "cli.signIn.starting")}
            </Text>
            <View class="flex-row items-center gap-2">
              <If when={challenge()}>
                {(item) => (
                  <Button
                    testID="wecom-robot-signin-open"
                    variant="outline"
                    size="sm"
                    onPress={() => void openAllowedExternalUrl(item().pageUrl, WECOM_ROBOT_LINK_ORIGINS)}
                  >
                    {t("wecomRobot.openLink")}
                  </Button>
                )}
              </If>
              <Button testID="wecom-robot-signin-cancel" variant="ghost" size="sm" onPress={cancel}>
                {t("common.cancel")}
              </Button>
            </View>
          </View>
        </View>
      </If>
      <If when={state() === "needs_admin"}>
        <ImNeedsAdminGuidance vendor="wecom" testIDPrefix="wecom-robot" />
      </If>
      <If when={state() === "used_elsewhere"}>
        <View testID="wecom-robot-used-elsewhere-notice" class="ml-14 mt-1 rounded-lg border border-border bg-muted p-3">
          <Text class="text-xs text-muted-foreground">{t("wecomRobot.usedElsewhereHint")}</Text>
        </View>
      </If>
      <If when={failed()}>
        {(message) => <ErrorText testID="wecom-robot-error" class="pl-14 pt-1" message={message()} />}
      </If>
    </View>
  );
}
