import { signal, Text, View } from "nsh";
import { DINGTALK_ROBOT_LINK_ORIGINS } from "../../../../src/bridge/domains/dingtalk-robot.ts";
import { bridge, toBridgeCallError } from "../../bridge.ts";
import { t } from "../../i18n.ts";
import { openAllowedExternalUrl } from "../../links.ts";
import {
  clearDingtalkRobotAuth,
  dingtalkRobotAuth,
  dingtalkRobotView,
  reloadDingtalkRobotView,
  reloadImPushView,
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
    reloadDingtalkRobotView();
    reloadImPushView();
  }
}

const connect = () => {
  clearDingtalkRobotAuth();
  void run(() => bridge.call("dingtalkRobot.connect", undefined));
};
const probe = () => {
  clearDingtalkRobotAuth();
  void run(() => bridge.call("dingtalkRobot.probe", undefined));
};
const cancel = () => void run(() => bridge.call("dingtalkRobot.cancel", undefined));
const disconnect = () => void run(() => bridge.call("dingtalkRobot.disconnect", undefined));

const state = () => dingtalkRobotView()?.state ?? "unavailable";

/** Status badges on the DingTalk enterprise robot row: unverified until probed (R7), needs_admin, then waiting for first hello. */
export function DingtalkRobotBadges() {
  return (
    <View class="flex-row items-center gap-2">
      <If when={state() === "needs_admin"}>
        <Badge testID="dingtalk-robot-needs-admin" variant="warning">{t("cli.needsAdmin")}</Badge>
      </If>
      <If when={state() === "unverified"}>
        <Badge testID="dingtalk-robot-unverified" variant="warning">{t("dingtalkRobot.unverified")}</Badge>
      </If>
      <If when={state() === "waiting_hello"}>
        <Badge testID="dingtalk-robot-waiting-hello" variant="warning">{t("dingtalkRobot.sayHello")}</Badge>
      </If>
    </View>
  );
}

/** Primary action and overflow menu on the DingTalk enterprise robot row (#3223 Stage A). */
export function DingtalkRobotAction() {
  return (
    <View class="flex-row items-center gap-2">
      <If when={state() === "none" || state() === "expired"}>
        <Button testID="dingtalk-robot-connect" variant="outline" size="sm" loading={busy()} onPress={connect}>
          {t(state() === "expired" ? "wechat.reconnect" : "notify.phoneConnect")}
        </Button>
      </If>
      <If when={state() === "needs_admin"}>
        <Button testID="dingtalk-robot-retry" variant="outline" size="sm" loading={busy()} onPress={connect}>
          {t("common.retry")}
        </Button>
      </If>
      <If when={state() === "unverified"}>
        <Button testID="dingtalk-robot-retry" variant="outline" size="sm" loading={busy()} onPress={probe}>
          {t("common.retry")}
        </Button>
      </If>
      <If when={state() === "unverified" || state() === "waiting_hello" || state() === "connected"}>
        <DropdownMenu
          testID="dingtalk-robot-more-menu"
          align="end"
          trigger={
            <Button variant="ghost" testID="dingtalk-robot-more" size="icon-sm" loading={busy()} accessibilityLabel={t("watch.more")}>
              <Icon name="ellipsis" />
            </Button>
          }
        >
          <DropdownMenuItem testID="dingtalk-robot-disconnect" onSelect={disconnect}>
            {t("drive.disconnect")}
          </DropdownMenuItem>
        </DropdownMenu>
      </If>
    </View>
  );
}

/** Inline device-registration QR panel, `needs_admin` dual guidance, and error line under the DingTalk enterprise robot row. */
export function DingtalkRobotSignIn() {
  const auth = () => dingtalkRobotView()?.auth;
  const challenge = () => {
    const current = auth();
    return current?.state === "challenge" ? current : null;
  };
  const failed = () => {
    const last = dingtalkRobotAuth();
    if (failure() !== null) return failure();
    return state() !== "signing_in" && state() !== "needs_admin" && last?.state === "failed"
      ? t(`dingtalkRobot.failed.${last.code}`)
      : null;
  };
  return (
    <View>
      <If when={state() === "signing_in"}>
        <View testID="dingtalk-robot-signin" class="ml-14 flex-row flex-wrap items-center gap-4 rounded-lg bg-muted p-4">
          <If when={challenge()} else={<Spinner />}>
            {(item) => (
              <QrCode
                testID="dingtalk-robot-signin-qr"
                text={item().verificationUrl}
                moduleSize={3}
                accessibilityLabel={t("dingtalkRobot.scan")}
              />
            )}
          </If>
          <View class="flex-1 min-w-48 gap-2">
            <Text role="header" accessibilityLevel={3} class="text-sm font-semibold text-foreground">
              {t(auth()?.state === "verifying"
                ? "dingtalkRobot.verifying"
                : challenge() !== null
                  ? "dingtalkRobot.scan"
                  : "cli.signIn.starting")}
            </Text>
            <If when={challenge()?.userCode}>
              {(code) => (
                <Text testID="dingtalk-robot-signin-code" class="text-xs font-mono text-muted-foreground">
                  {code()}
                </Text>
              )}
            </If>
            <View class="flex-row items-center gap-2">
              <If when={challenge()}>
                {(item) => (
                  <Button
                    testID="dingtalk-robot-signin-open"
                    variant="outline"
                    size="sm"
                    onPress={() => void openAllowedExternalUrl(item().verificationUrl, DINGTALK_ROBOT_LINK_ORIGINS)}
                  >
                    {t("dingtalkRobot.openLink")}
                  </Button>
                )}
              </If>
              <Button testID="dingtalk-robot-signin-cancel" variant="ghost" size="sm" onPress={cancel}>
                {t("common.cancel")}
              </Button>
            </View>
          </View>
        </View>
      </If>
      <If when={state() === "needs_admin"}>
        <ImNeedsAdminGuidance vendor="dingtalk" testIDPrefix="dingtalk-robot" />
      </If>
      <If when={failed()}>
        {(message) => <ErrorText testID="dingtalk-robot-error" class="pl-14 pt-1" message={message()} />}
      </If>
    </View>
  );
}
