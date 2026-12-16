import { signal, Text, View } from "nsh";
import { t } from "../../i18n.ts";
import { bridge, toBridgeCallError } from "../../bridge.ts";
import { openAllowedExternalUrl } from "../../links.ts";
import { clearCliConnectorAuth, cliConnectorAuth, hostReady, reloadCliConnectorViews, reloadImPushView } from "../../store.ts";
import { CLI_LINK_ORIGINS, type CliConnectorId, type CliConnectorView } from "../../../../src/bridge/domains/cli-connectors.ts";
import { Badge, Button, DropdownMenu, DropdownMenuItem, Icon, Spinner } from "../../ui/index.ts";
import { ConnectorMark } from "./ConnectorMark.tsx";
import { ImNeedsAdminGuidance } from "./ImNeedsAdminGuidance.tsx";
import { DeviceSignIn } from "./OAuthConnector.tsx";
import { ErrorText } from "./SettingsLayout.tsx";

const busy = signal<CliConnectorId | null>(null);
const failure = signal<{ id: CliConnectorId; message: string } | null>(null);

async function run(id: CliConnectorId, work: () => Promise<unknown>): Promise<void> {
  if (busy() !== null) return;
  busy.set(id);
  failure.set(null);
  try {
    await work();
  } catch (error) {
    failure.set({ id, message: toBridgeCallError(error).message });
  } finally {
    busy.set(null);
    reloadCliConnectorViews();
    if (id === "feishu") reloadImPushView();
  }
}

const connect = (id: CliConnectorId) => {
  clearCliConnectorAuth(id);
  void run(id, () => bridge.call(`${id}.connect`, { mode: "device-code" }));
};

/**
 * Settings › Connections › 飞书 / 钉钉 (ADR-0077): each signs in through the vendor's own CLI, which the app installs by
 * itself. Connect shows the vendor's page as a QR code with its one-time code (飞书 takes two: create the app, then
 * allow it) and opens it in the browser; the row fills itself in once done. A company that must turn on CLI access
 * first shows as waiting for its admin with personal-org / company-admin dual guidance (#3223) and Retry. Connected,
 * Disconnect is in the ⋯ menu.
 */
export function CliConnector(props: { id: CliConnectorId; view: CliConnectorView }) {
  const id = () => props.id;
  const state = () => props.view.state;
  const isBusy = () => busy() === props.id;
  const auth = () => props.view.auth;
  const failed = () => {
    const own = failure();
    if (own?.id === props.id) return own.message;
    const push = cliConnectorAuth(props.id);
    return state() !== "needs_admin" && push?.state === "failed" ? t(`cli.failed.${push.code}`) : null;
  };
  const stepTitle = () => {
    const current = auth();
    if (props.id !== "feishu" || current === undefined) return undefined;
    return t(current.step === "create_app" ? "cli.signIn.createApp" : "cli.signIn.authorize");
  };
  return (
    <View testID={`${id()}-section`} class="gap-1">
      <View testID={`${id()}-row`} class="flex-row items-center gap-3 py-3">
        <ConnectorMark connector={id()} size="default" />
        <Text class="flex-1 min-w-0 text-sm font-medium text-foreground">{t(`connectors.${id()}Title`)}</Text>
        <If when={state() === "none" || state() === "expired"}>
          <Button testID={`${id()}-connect`} size="sm" loading={isBusy()} disabled={!hostReady() || busy() !== null} onPress={() => connect(props.id)}>
            {state() === "expired" ? t("drive.reconnect") : t("watch.row.connect")}
          </Button>
        </If>
        <If when={state() === "needs_admin"}>
          <View class="flex-row items-center gap-2">
            <Badge testID={`${id()}-state`} variant="warning">{t("cli.needsAdmin")}</Badge>
            <Button testID={`${id()}-retry`} variant="outline" size="sm" loading={isBusy()} disabled={!hostReady() || busy() !== null} onPress={() => connect(props.id)}>
              {t("common.retry")}
            </Button>
          </View>
        </If>
        <If when={state() === "connected"}>
          <View class="flex-row items-center gap-2">
            <Badge testID={`${id()}-state`} variant="success">
              <Icon name="check" />
              {t("watch.connection.connected")}
            </Badge>
            <DropdownMenu
              testID={`${id()}-menu`}
              align="end"
              trigger={
                <Button variant="ghost" testID={`${id()}-more`} size="icon-sm" loading={isBusy()} accessibilityLabel={t("watch.more")}>
                  <Icon name="ellipsis" />
                </Button>
              }
            >
              <DropdownMenuItem
                testID={`${id()}-disconnect`}
                icon="power"
                variant="destructive"
                disabled={busy() !== null}
                onSelect={() => void run(props.id, () => bridge.call(`${props.id}.disconnect`, undefined))}
              >
                {t("drive.disconnect")}
              </DropdownMenuItem>
            </DropdownMenu>
          </View>
        </If>
      </View>
      <If when={state() === "needs_admin"}>
        <ImNeedsAdminGuidance vendor={id()} testIDPrefix={id()} />
      </If>
      <If when={state() === "signing_in"}>
        <If
          when={auth()?.state === "challenge" ? (auth() as Extract<CliConnectorView["auth"] & object, { state: "challenge" }>) : null}
          else={
            <View testID={`${id()}-signin-starting`} class="ml-14 flex-row items-center gap-3 rounded-lg border border-border bg-card px-4 py-3">
              <Spinner />
              <Text class="flex-1 text-sm text-foreground">{t("cli.signIn.starting")}</Text>
              <Button testID={`${id()}-signin-cancel`} variant="ghost" size="sm" onPress={() => void run(props.id, () => bridge.call(`${props.id}.cancel`, undefined))}>
                {t("common.cancel")}
              </Button>
            </View>
          }
        >
          {(challenge) => (
            <DeviceSignIn
              testID={id()}
              verificationUrl={challenge().verificationUrl}
              userCode={challenge().userCode}
              title={stepTitle()}
              open={(url) => openAllowedExternalUrl(url, CLI_LINK_ORIGINS[props.id])}
              onCancel={() => void run(props.id, () => bridge.call(`${props.id}.cancel`, undefined))}
            />
          )}
        </If>
      </If>
      <If when={failed()}>
        {(message) => <ErrorText testID={`${id()}-error`} class="pl-14 pt-1" message={message()} />}
      </If>
    </View>
  );
}
