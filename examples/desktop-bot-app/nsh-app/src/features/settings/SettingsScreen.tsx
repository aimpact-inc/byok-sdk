import { t } from "../../i18n.ts";
import { computed, resource, signal, Text, View } from "nsh";
import brand from "../../../../brand.config.ts";
import { bridgeErrorText } from "../../statusCopy.ts";
import {
  appearance,
  dreamingSaveSettled,
  hostReady,
  isQuitting,
  boardView,
  openSettings,
  readDevice,
  readHostSettings,
  saveDreaming,
  saveNextPrompt,
  setAppearance,
  type AppearanceMode,
  type SettingsPage,
} from "../../store.ts";
import { KeysScreen, type KeysScreenProps } from "../keys/KeysScreen.tsx";
import { LoginItemControl } from "../shell/LoginItemControl.tsx";
import { DiagnosticsExportButton } from "../shell/RecoveryPanel.tsx";
import { AgentsPanel } from "./AgentsPanel.tsx";
import { ConnectAppsPage } from "./ConnectAppsPage.tsx";
import { ConnectionsPage } from "./ConnectionsPage.tsx";
import { BotComponentsSection } from "./BotComponentsSection.tsx";
import { DevicePanel } from "./DevicePanel.tsx";
import { DreamingForm } from "./DreamingForm.tsx";
import { AbilitiesPage } from "./AbilitiesPage.tsx";
import { LanguageSetting } from "./LanguageSetting.tsx";
import { McpPanel } from "./McpPanel.tsx";
import { NextPromptSetting } from "./NextPromptSetting.tsx";
import { NotificationSetting } from "./NotificationSetting.tsx";
import { PriceConventionSetting } from "./PriceConventionSetting.tsx";
import { ProvidersSection } from "./ProvidersSection.tsx";
import { PageIntro, Row, Section } from "./SettingsLayout.tsx";
import { PluginsSettings } from "./PluginsSettings.tsx";
import { loadSkillsTranslations } from "./skillsLabels.ts";
import { SkillsSettings } from "./SkillsSettings.tsx";
import { UpdateSettings } from "./UpdateSettings.tsx";
import { PlanSection } from "./UsagePlan.tsx";
import { Button, Spinner, Tabs, TabsList, TabsTrigger } from "../../ui/index.ts";

loadSkillsTranslations();

const failureText = (error: unknown) => (error === undefined ? null : bridgeErrorText(error));

export interface SettingsScreenProps {
  page: SettingsPage;
  languageLoadFailed?: boolean;
  priceConventionLoadFailed?: boolean;
  onNotify: KeysScreenProps["onNotify"];
}

function Alert(props: { testID: string; text: string }) {
  return (
    <View testID={props.testID} role="alert">
      <Text class="text-xs text-destructive">{props.text}</Text>
    </View>
  );
}

/**
 * One Settings page, laid out per its board (DESIGN.md §17). The page reads `settings.device` (Device, Agents) and
 * `settings.get` (General) when it shows and on Check again / Refresh, never on a Host hint; the resources keep only
 * the latest read and drop it when the page unmounts. The dreaming models come from the store's shared `boardView`.
 */
export function SettingsScreen(props: SettingsScreenProps) {
  const deviceReads = signal(0);
  const settingsReads = signal(0);
  // Consumed once by the read triggered by t("common.checkAgain") on Agents, so a Host restart while mounted gets the
  // default read.
  let pendingCheckAuth = false;
  const activeCheckAuth = signal(false);
  const ready = computed(() => hostReady());
  const readsDevice = () => props.page === "device" || props.page === "agents";
  const readsSettings = () => props.page === "general";
  const device = resource(
    () => (ready() && readsDevice() ? deviceReads() : false),
    async () => {
      const checkAuth = pendingCheckAuth;
      pendingCheckAuth = false;
      activeCheckAuth.set(checkAuth);
      return await readDevice(checkAuth ? { checkAuth: true } : undefined);
    },
  );
  const checkingAuth = computed(() => device.loading() && activeCheckAuth());
  // `load` names the read: a new one mounts a new dreaming form from it, a save keeps the form (`mutate`, same load).
  // A read waits for a running save (also one started before a page switch remounted this screen), so it never
  // mounts the form on the value before the save. A read whose page went away while it waited sends nothing.
  const settings = resource(
    () => (ready() && readsSettings() ? settingsReads() + 1 : false),
    async (load, info) => {
      await dreamingSaveSettled();
      info.signal.throwIfAborted();
      const { dreaming, nextPrompt } = await readHostSettings();
      return { load, dreaming, nextPrompt };
    },
  );
  const deviceFailure = () => failureText(device.error());
  const settingsFailure = () => failureText(settings.error());
  const modelsFailure = () => failureText(boardView.error());
  const loadedSettings = () => (settingsFailure() === null ? settings() : undefined);
  const loadedDevice = () => (deviceFailure() === null ? device() : undefined);
  const deviceLoading = () => ready() && device() === undefined && deviceFailure() === null;
  const models = () => boardView()?.models;

  const rereadDevice = () => {
    if (!ready()) return;
    pendingCheckAuth = false;
    deviceReads.update((n) => n + 1);
  };
  const checkAgain = () => {
    if (!ready() || device.loading()) return;
    pendingCheckAuth = true;
    deviceReads.update((n) => n + 1);
  };

  return (
    <View testID="settings-section" class="gap-6">
      <If when={props.page === "general"}>
        <View testID="settings-page-general" class="gap-6">
          <Section title={t("settings.appearance")}>
            <LanguageSetting loadFailed={props.languageLoadFailed ?? false} />
            <Row label={t("settings.theme")}>
              <Tabs value={appearance()} onValueChange={(value) => setAppearance(value as AppearanceMode)}>
                <TabsList testID="appearance-tabs" accessibilityLabel={t("settings.theme")}>
                  <TabsTrigger testID="theme-light" value="light">
                    {t("app.light")}
                  </TabsTrigger>
                  <TabsTrigger testID="theme-dark" value="dark">
                    {t("app.dark")}
                  </TabsTrigger>
                  <TabsTrigger testID="theme-system" value="system">
                    {t("app.system")}
                  </TabsTrigger>
                </TabsList>
              </Tabs>
            </Row>
            <PriceConventionSetting loadFailed={props.priceConventionLoadFailed ?? false} />
          </Section>

          <If when={loadedSettings()}>
            {(loaded) => (
              <Section testID="settings-input" title={t("settings.input")}>
                <Each of={[loaded()]} key={(entry) => entry.load}>
                  {(entry) => (
                    <NextPromptSetting
                      saved={() => entry().nextPrompt}
                      save={saveNextPrompt}
                      onSaved={(nextPrompt) => settings.mutate({ ...entry(), nextPrompt })}
                    />
                  )}
                </Each>
              </Section>
            )}
          </If>

          <Section testID="settings-notifications" title={t("settings.notifications")}>
            <NotificationSetting />
          </Section>

          <Section title={t("settings.startup")}>
            <LoginItemControl />
          </Section>

          <Section testID="settings-dreaming" title={t("settings.dreaming")}>
            <If when={settingsFailure() ?? modelsFailure()}>
              <View class="px-4 py-2 gap-1">
                <If when={settingsFailure()}>
                  {(message) => (
                    <View class="flex-row items-center gap-3">
                      <View class="flex-1">
                        <Alert testID="settings-dreaming-load-error" text={t("settings.settingsError", { error: message() })} />
                      </View>
                      <Button
                        testID="settings-dreaming-retry"
                        variant="outline"
                        size="sm"
                        loading={settings.loading()}
                        onPress={() => settingsReads.update((n) => n + 1)}
                      >
                        {t("common.retry")}
                      </Button>
                    </View>
                  )}
                </If>
                <If when={modelsFailure()}>
                  {(message) => <Alert testID="settings-models-error" text={t("settings.modelsError", { error: message() })} />}
                </If>
              </View>
            </If>
            <If when={!ready()}>
              <Row>
                <Text class="text-xs flex-1 text-muted-foreground">{t("settings.wait")}</Text>
              </Row>
            </If>
            <If when={models()}>
              {(choices) => (
                <If when={loadedSettings()}>
                  {(loaded) => (
                    <Each of={[loaded()]} key={(entry) => entry.load}>
                      {(entry) => (
                        <DreamingForm
                          saved={() => entry().dreaming}
                          models={choices()}
                          reading={settings.loading()}
                          save={saveDreaming}
                          onSaved={(dreaming) => settings.mutate({ ...entry(), dreaming })}
                        />
                      )}
                    </Each>
                  )}
                </If>
              )}
            </If>
            <If when={ready() && loadedSettings() === undefined && settingsFailure() === null}>
              <Row>
                <Spinner label={t("settings.settingsLoading")} />
              </Row>
            </If>
          </Section>

        </View>
      </If>

      <If when={props.page === "device"}>
        <View testID="settings-page-device" class="gap-6">
          <PageIntro text={ready() ? undefined : t("settings.wait")}>
            <Button
              testID="settings-refresh"
              variant="outline"
              size="sm"
              loading={device.loading()}
              disabled={!ready()}
              onPress={rereadDevice}
            >
              {t("common.checkAgain")}
            </Button>
          </PageIntro>
          <If when={deviceFailure()}>
            {(message) => <Alert testID="settings-device-error" text={t("settings.deviceError", { error: message() })} />}
          </If>
          <If when={loadedDevice()}>
            {(view) => <DevicePanel device={view()} />}
          </If>
          <If when={deviceLoading()}>
            <Spinner label={t("settings.deviceLoading")} />
          </If>
          <If when={ready()}>
            <BotComponentsSection />
          </If>
          <Section title={t("settings.diagnostics")}>
            <Row>
              <DiagnosticsExportButton testID="settings-diagnostics-btn" disabled={isQuitting() || !ready()} />
            </Row>
          </Section>
        </View>
      </If>

      <If when={props.page === "agents"}>
        <View testID="settings-page-agents" class="gap-6">
          <PageIntro text={ready() ? undefined : t("settings.wait")} />
          <If when={deviceFailure()}>
            {(message) => <Alert testID="settings-agents-error" text={t("settings.agentsError", { error: message() })} />}
          </If>
          <AgentsPanel
            runtimes={loadedDevice()?.runtimes}
            onCheckAgain={checkAgain}
            checking={checkingAuth()}
            checkDisabled={!ready() || device.loading()}
          />
          <If when={deviceLoading()}>
            <Spinner label={t("settings.agentsLoading")} />
          </If>
          <PlanSection />
          <ProvidersSection />
        </View>
      </If>

      <If when={props.page === "agents/pi"}>
        <View testID="settings-page-agents-pi">
          <KeysScreen
            onNotify={props.onNotify}
            leading={
              <View role="navigation" accessibilityLabel={t("settings.breadcrumb")} class="flex-row items-center gap-1">
                <Button testID="settings-back-agents" variant="ghost" size="sm" onPress={() => openSettings("agents")}>
                  {t("settings.page.agents")}
                </Button>
                <Text class="text-sm text-muted-foreground" accessibilityElementsHidden>›</Text>
                <Text class="text-sm text-muted-foreground">{t("keys.crumbPi")}</Text>
                <Text class="text-sm text-muted-foreground" accessibilityElementsHidden>›</Text>
                <Text class="text-sm font-semibold text-foreground">{t("keys.crumbKeys")}</Text>
              </View>
            }
          />
        </View>
      </If>

      <If when={props.page === "skills"}>
        <View testID="settings-page-skills" class="gap-6">
          <If when={ready()} else={<Text class="text-xs text-muted-foreground">{t("settings.wait")}</Text>}>
            <SkillsSettings />
          </If>
        </View>
      </If>

      <If when={props.page === "plugins"}>
        <View testID="settings-page-plugins" class="gap-6">
          <If when={ready()} else={<Text class="text-xs text-muted-foreground">{t("settings.wait")}</Text>}>
            <PluginsSettings />
          </If>
        </View>
      </If>

      <If when={props.page === "mcp"}>
        <View testID="settings-page-mcp" class="gap-6">
          <McpPanel />
        </View>
      </If>

      <If when={props.page === "connectors"}>
        <View testID="settings-page-connectors" class="gap-6">
          <ConnectionsPage />
        </View>
      </If>

      <If when={props.page === "abilities"}>
        <View testID="settings-page-abilities" class="gap-6">
          <AbilitiesPage />
        </View>
      </If>

      <If when={props.page === "updates"}>
        <View testID="settings-page-updates" class="gap-6">
          <UpdateSettings releasePageUrl={brand.releasePageUrl} allowedOrigins={brand.externalOrigins} />
        </View>
      </If>

      <If when={props.page === "apps"}>
        <View testID="settings-page-apps" class="gap-6">
          <ConnectAppsPage part="apps" />
        </View>
      </If>
    </View>
  );
}
