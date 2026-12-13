import { View } from "nsh";
import { t } from "../../i18n.ts";
import { cliConnectorViews, connectView, googleView, hostReady, microsoftView, mobileRemoteSetupView, notionView, watchView } from "../../store.ts";
import { CLI_CONNECTORS } from "../../../../src/bridge/domains/cli-connectors.ts";
import { ConnectAppsPage } from "./ConnectAppsPage.tsx";
import { ConnectorsPage } from "./ConnectorsPage.tsx";
import { CliConnector } from "./CliConnector.tsx";
import { DriveConnector } from "./DriveConnector.tsx";
import { MicrosoftConnector } from "./MicrosoftConnector.tsx";
import { MobileRemoteSection } from "./MobileRemoteSection.tsx";
import { NotionConnector } from "./NotionConnector.tsx";
import { PageIntro } from "./SettingsLayout.tsx";

/**
 * Settings › Connections (#2993; settings review 2026-12-10): the connectors this build has, one under the other, each a
 * flat row with its status and the one action that fits now, its rarer actions in a ⋯ menu: Cloudflare (when the build
 * has watches), Google Drive (when the build ships a Google client, ADR-0075), Microsoft 365 (when the build ships a
 * Microsoft client, ADR-0078), Notion (ADR-0076), 飞书 and 钉钉 (ADR-0077), then its product account (when the build has
 * one, ADR-065 D2). Each reads and reports its own errors.
 * The MCP server for other apps lives in Advanced › Use from other apps.
 */
export function ConnectionsPage() {
  const google = () => {
    const view = googleView();
    return view == null || view.state === "unavailable" ? null : view;
  };
  const microsoft = () => {
    const view = microsoftView();
    return view == null || view.state === "unavailable" ? null : view;
  };
  return (
    <View testID="connections-page" class="gap-6">
      <PageIntro text={hostReady() ? undefined : t("settings.wait")} />
      <If when={mobileRemoteSetupView()}>
        {(view) => <MobileRemoteSection view={view()} />}
      </If>
      <If when={watchView() !== null}>
        <ConnectorsPage />
      </If>
      <If when={google()}>
        {(view) => <DriveConnector view={view()} />}
      </If>
      <If when={microsoft()}>
        {(view) => <MicrosoftConnector view={view()} />}
      </If>
      <If when={notionView()}>
        {(view) => <NotionConnector view={view()} />}
      </If>
      <Each of={CLI_CONNECTORS} key={(id) => id}>
        {(id) => (
          <If when={cliConnectorViews[id()]()}>
            {(view) => <CliConnector id={id()} view={view()} />}
          </If>
        )}
      </Each>
      <ConnectAppsPage part="account" />
    </View>
  );
}
