import { appLocale, t } from "../../i18n.ts";
import { computed, resource, Scroll, signal, Text, View } from "nsh";
import { collidingMcpToolsetServerName } from "@byok-sdk/wire/constants";
import { rolePreset } from "../../../../brand.config.ts";
import type { ModelChoice, RolePreset } from "../../../../src/host/conversation/catalog.ts";
import type { BotProfile } from "../../../../src/host/store/types.ts";
import { bridgeErrorText, errorText } from "../../statusCopy.ts";
import {
  hostReady, openMcpSettings, readBotConnectors, readDevice, readSkills, readToolsets, saveBot,
  openSettings, setBotConnector,
} from "../../store.ts";
import type { BotConnectorView } from "../../../../src/bridge/domains/bot.ts";
import { agentPickerItems, choiceAvailability } from "./availability.ts";
import { BotConnectorsPanel } from "./BotConnectorsPanel.tsx";
import { BotMemoryPanel } from "./BotMemoryPanel.tsx";
import { BotSkillsPicker } from "./BotSkillsPicker.tsx";
import { BotToolsPanel } from "./BotToolsPanel.tsx";
import { createCommand } from "./command.ts";
import { Badge, Button, Dialog, DialogHeader, DialogTitle, Field, FieldLabel, Input, Select, type SelectOption, Spinner, Switch, Tabs, TabsList, TabsTrigger, Textarea } from "../../ui/index.ts";

export interface ProfileEditorProps {
  initial: BotProfile;
  /** The brand's role presets a new Bot can start from. */
  roles: readonly RolePreset[];
  /** Every model the Host offers; the picker marks each with its runtime's availability. */
  models: readonly ModelChoice[];
  /** The new Bot's id once created; undefined when closed without creating it. */
  onDone: (saved: string | undefined) => void;
}

/** The "Start from" value of a Bot that starts from no preset. */
const CUSTOM = "(custom)";

/**
 * The New Bot sheet: creates a Bot in a modal sheet with Profile, Memory and Tools tabs over one fixed footer, so
 * Create Bot stays visible on every tab. The id comes with `initial` and stays, so a retried save is the same command
 * to the Host. A new Bot starts from Custom or a brand role preset, which fills its role and persona; it has no home
 * yet, so its Memory tab only holds the dreaming switch. An existing Bot is edited in its settings tab in the right
 * panel (`BotSettingsPane.tsx`, owner 2026-12-07), never here.
 *
 * Profile also holds Act on its own (#1229), sent in `bot.save`. Tools holds the
 * Bot's connector switches (ADR-059 D14), toolsets and skills; it opens for every agent, and a section the agent
 * cannot take says so. A connector switched on is sent after `bot.save`, so the Bot exists before it.
 *
 * The Agent picker reads `settings.device` when the sheet opens and on Check again (`checkAuth`). It lists the models
 * grouped by agent, Pi's keys profiles under Pi, each with its status; a runtime that is not installed is
 * not listed. A new Bot takes only a selectable agent and starts on the first one.
 */
export function ProfileEditor(props: ProfileEditorProps) {
  const profile = signal<BotProfile>(props.initial);
  const tab = signal<"profile" | "memory" | "tools">("profile");
  const toolsetDraft = signal<{ ids: readonly string[]; revision: string } | null>(null);
  const toolsetReads = signal(0);
  const toolsets = resource(() => hostReady() && toolsetReads() > 0 ? toolsetReads() : false, readToolsets);
  const savedToolsets = props.initial.toolsets ?? [];
  const selectedToolsets = () => toolsetDraft()?.ids ?? savedToolsets;
  const collision = computed(() => collidingMcpToolsetServerName((toolsets()?.toolsets ?? [])
    .filter(({ id }) => selectedToolsets().includes(id)).map(({ servers }) => servers.map(({ name }) => name))));
  const refreshToolsets = () => {
    toolsetDraft.set(null);
    toolsetReads.update(count => count + 1);
  };
  const toggleToolset = (id: string, checked: boolean) => {
    const registry = toolsets();
    if (!registry) return;
    const selection = new Set(selectedToolsets());
    if (checked) selection.add(id);
    else selection.delete(id);
    const unchanged = selection.size === savedToolsets.length && savedToolsets.every(saved => selection.has(saved));
    toolsetDraft.set(unchanged ? null : { ids: [...selection].sort(), revision: toolsetDraft()?.revision ?? registry.revision });
  };
  const savedSkills = props.initial.skills ?? [];
  const skillDraft = signal<{ ids: readonly string[]; revision: string } | null>(null);
  const skillReads = signal(0);
  const skills = resource(() => hostReady() && skillReads() > 0 ? skillReads() : false, () => readSkills());
  const selectedSkills = () => skillDraft()?.ids ?? savedSkills;
  const refreshSkills = () => {
    skillDraft.set(null);
    skillReads.update(count => count + 1);
  };
  const toggleSkill = (id: string, checked: boolean) => {
    const library = skills();
    if (!library) return;
    const selection = new Set(selectedSkills());
    if (checked) selection.add(id);
    else selection.delete(id);
    const unchanged = selection.size === savedSkills.length && savedSkills.every(saved => selection.has(saved));
    skillDraft.set(unchanged ? null : { ids: [...selection].sort(), revision: skillDraft()?.revision ?? library.revision });
  };
  // Connectors (ADR-059 D14): read when Tools opens; a changed switch is sent after `bot.save`, so a new Bot exists first.
  const connectorReads = signal(0);
  const connectors = resource(() => hostReady() && connectorReads() > 0 ? connectorReads() : false, () => readBotConnectors(props.initial.id));
  const connectorDraft = signal<ReadonlyMap<BotConnectorView["id"], boolean>>(new Map());
  const savedConnector = (id: BotConnectorView["id"]) => connectors()?.connectors.find((connector) => connector.id === id)?.enabled ?? false;
  const connectorEnabled = (id: BotConnectorView["id"]) => connectorDraft().get(id) ?? savedConnector(id);
  const toggleConnector = (id: BotConnectorView["id"], enabled: boolean) => connectorDraft.update((draft) => {
    const next = new Map(draft);
    if (enabled === savedConnector(id)) next.delete(id);
    else next.set(id, enabled);
    return next;
  });
  const refreshConnectors = () => {
    connectorDraft.set(new Map());
    connectorReads.update(count => count + 1);
  };
  // Act on its own (#1229, #3019): a new Bot starts on, as K8's default (ADR-057 D10); `bot.save` sends what the form shows.
  const autonomy = signal<"observe" | "auto">("auto");
  const toggleAutonomy = (checked: boolean) => autonomy.set(checked ? "auto" : "observe");
  const savedDreaming = props.initial.dreaming !== false;
  const dreamingDraft = signal<boolean | null>(null);
  const dreaming = () => dreamingDraft() ?? savedDreaming;
  const toggleDreaming = (checked: boolean) => dreamingDraft.set(checked === savedDreaming ? null : checked);
  // The Host refuses a connector switched on while the device is not connected (another window disconnected meanwhile).
  const command = createCommand((error) =>
    error.message.startsWith("connector_not_connected") ? t("connectors.notConnectedError") : errorText(error.code));
  const edit = (patch: Partial<BotProfile>) => profile.update((current) => ({ ...current, ...patch }));

  // "Start from": a preset fills role and persona; going back to Custom clears them only while they are untouched.
  const startFrom = signal(CUSTOM);
  let applied: { readonly role: string; readonly persona: string } | null = null;
  const startItems = (): SelectOption[] => [
    { value: CUSTOM, title: t("profile.startCustom") },
    ...props.roles.map(({ id }) => ({ value: id, title: rolePreset(id, appLocale()).label })),
  ];
  const pickStart = (value: string | null) => {
    if (value === null) return;
    const current = profile();
    const untouched = applied !== null && current.role === applied.role && current.persona === applied.persona;
    startFrom.set(value);
    if (value === CUSTOM) {
      if (untouched) edit({ role: "", persona: "" });
      applied = null;
      return;
    }
    const { role, persona } = rolePreset(value, appLocale());
    applied = { role, persona };
    edit({ role, persona });
  };

  const deviceReads = signal(0);
  // Consumed once by the read that Check again triggers.
  let pendingCheckAuth = false;
  const device = resource(
    () => (hostReady() ? deviceReads() : false),
    async () => {
      const checkAuth = pendingCheckAuth;
      pendingCheckAuth = false;
      const view = await readDevice(checkAuth ? { checkAuth: true } : undefined);
      const first = props.models.find((model) => choiceAvailability(model, view.runtimes).selectable);
      if (profile().model === "" && first !== undefined) {
        edit({ model: first.id });
      }
      return view;
    },
  );
  const checkAgain = () => {
    pendingCheckAuth = true;
    deviceReads.update((n) => n + 1);
  };
  const deviceFailure = () => {
    const error = device.error();
    return error === undefined ? null : bridgeErrorText(error);
  };
  const availability = (model: ModelChoice) => choiceAvailability(model, device()?.runtimes);
  // One section per agent, Pi's keys profiles under Pi (#2992). A runtime that is not installed is left out, unless it is
  // the Bot's own agent, which the picker always shows.
  const agentItems = (): SelectOption[] => agentPickerItems(props.models, device()?.runtimes, profile().model);
  const selected = () => props.models.find((model) => model.id === profile().model);
  const supportsToolsets = () => selected()?.mcpToolsets === true;
  const supportsSkills = () => selected()?.skills === true;
  const noneSelectable = computed(
    () => device() !== undefined && !props.models.some((model) => availability(model).selectable),
  );
  // The selected agent's status when it is not plainly ready: why it cannot run, or that it needs a sign-in.
  const selectedNotice = () => {
    const model = selected();
    if (model === undefined || device() === undefined) {
      return undefined;
    }
    const { status, selectable } = availability(model);
    return status === null || selectable ? undefined : { model, status };
  };
  const complete = () => {
    const current = profile();
    // The persona is optional (#2704): an empty one gives the Bot no extra instructions.
    if (current.name === "" || current.role === "" || current.model === ""
      || (selectedToolsets().length > 0 && !supportsToolsets())
      || (selectedSkills().length > 0 && !supportsSkills())
      || (toolsetDraft() !== null && collision() !== undefined)) {
      return false;
    }
    // An existing Bot keeps its agent whatever its runtime's state; a new or changed one needs a selectable agent.
    const model = selected();
    return model !== undefined && availability(model).selectable;
  };
  const openTools = () => {
    tab.set("tools");
    if (toolsetReads() === 0) refreshToolsets();
    if (skillReads() === 0) refreshSkills();
    if (connectorReads() === 0) refreshConnectors();
  };
  const close = () => {
    if (!command.busy()) props.onDone(undefined);
  };
  // Another screen takes over: the sheet closes without saving first.
  const leave = (go: () => void) => {
    props.onDone(undefined);
    go();
  };
  const save = async () => {
    const { toolsets: _toolsets, skills: _skills, dreaming: _dreaming, preset: _preset, ...current } = profile();
    const preset = startFrom() === CUSTOM ? undefined : startFrom();
    const selection = toolsetDraft();
    const skillSelection = skillDraft();
    const dreamingSelection = dreamingDraft();
    const params = {
      ...current,
      ...(preset === undefined ? {} : { preset }),
      ...(selection ? { toolsets: selection.ids, toolsetsRevision: selection.revision } : {}),
      ...(skillSelection ? { skills: skillSelection.ids, skillsRevision: skillSelection.revision } : {}),
      ...(dreamingSelection === null ? {} : { dreaming: dreamingSelection }),
      autonomy: autonomy(),
    };
    const switches = [...connectorDraft()];
    if (await command.run(async () => {
      await saveBot(params);
      for (const [connector, enabled] of switches) await setBotConnector(current.id, connector, enabled);
    })) {
      props.onDone(current.id);
    }
  };

  return (
    <Dialog
      testID="conv-profile"
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
      dismissible={!command.busy()}
      closeOnBackdropPress={false}
      class="w-140 h-170 p-0 gap-0"
    >
      <DialogHeader class="pl-6 pr-14 pt-6 pb-3">
        <DialogTitle>{t("profile.new")}</DialogTitle>
      </DialogHeader>
      <View class="px-6 pb-3">
        <Tabs
          value={tab()}
          onValueChange={(value) => (value === "tools" ? openTools() : tab.set(value as "profile" | "memory"))}
        >
          <TabsList testID="conv-profile-tabs" accessibilityLabel={t("profile.sheet")} class="w-full">
            <TabsTrigger testID="conv-profile-tab-profile" value="profile">
              {t("profile.profile")}
            </TabsTrigger>
            <TabsTrigger testID="conv-profile-tab-memory" value="memory">
              {t("profile.memory")}
            </TabsTrigger>
            <TabsTrigger testID="conv-profile-tab-tools" value="tools">
              {t("profile.tools")}
            </TabsTrigger>
          </TabsList>
        </Tabs>
      </View>
      <Scroll testID="conv-profile-body" class="flex-1" contentClass="gap-4 px-6 pt-1 pb-4">
        <If when={tab() === "profile"}>
          <View class="gap-4">
            <View class="flex-row flex-wrap gap-3">
              <Field class="flex-1 min-w-0">
                <FieldLabel required>{t("profile.name")}</FieldLabel>
                <Input
                  testID="conv-profile-name"
                  accessibilityLabel={t("profile.name")}
                  placeholder={t("profile.namePlaceholder")}
                  value={profile().name}
                  onChange={(e) => edit({ name: e.value })}
                />
              </Field>
              <Field class="flex-1 min-w-0">
                <FieldLabel>{t("profile.startFrom")}</FieldLabel>
                <Select
                  testID="conv-profile-start"
                  accessibilityLabel={t("profile.startFrom")}
                  items={startItems()}
                  value={startFrom()}
                  onValueChange={pickStart}
                />
              </Field>
            </View>
            <Field>
              <FieldLabel required>{t("profile.role")}</FieldLabel>
              <Input
                testID="conv-profile-role"
                accessibilityLabel={t("profile.role")}
                placeholder={t("profile.rolePlaceholder")}
                value={profile().role}
                onChange={(e) => edit({ role: e.value })}
              />
            </Field>
            <Field>
              <FieldLabel>{t("profile.persona")}</FieldLabel>
              <Textarea
                testID="conv-profile-persona"
                accessibilityLabel={t("profile.persona")}
                placeholder={t("profile.personaPlaceholder")}
                value={profile().persona}
                onChange={(e) => edit({ persona: e.value })}
              />
            </Field>
            <Field>
              <FieldLabel required>{t("profile.agent")}</FieldLabel>
              <View class="gap-2">
                <View class="flex-row flex-wrap items-center gap-2">
                  <View class="flex-1 min-w-0">
                    <Select
                      testID="conv-profile-model"
                      accessibilityLabel={t("profile.agent")}
                      items={agentItems()}
                      value={profile().model}
                      onValueChange={(value) => {
                        if (value !== null) {
                          edit({ model: value });
                        }
                      }}
                    />
                  </View>
                  <Button
                    testID="conv-profile-check-again"
                    variant="outline"
                    size="sm"
                    loading={device.loading()}
                    disabled={!hostReady() || device.loading()}
                    onPress={checkAgain}
                  >
                    {t("common.checkAgain")}
                  </Button>
                </View>
                <If when={device() === undefined && deviceFailure() === null}>
                  <View class="flex-row flex-wrap items-center gap-2" accessibilityState={{ busy: true }}>
                    <Spinner />
                    <Text class="text-xs text-muted-foreground">{t("settings.agentsLoading")}</Text>
                  </View>
                </If>
                <If when={deviceFailure()}>
                  {(message) => (
                    <View role="alert" testID="conv-profile-agents-error">
                      <Text class="text-xs text-destructive">{t("settings.agentsError", { error: message() })}</Text>
                    </View>
                  )}
                </If>
                <If when={selectedNotice()}>
                  {(notice) => (
                    <View testID="conv-profile-model-status">
                      <View class="flex-row flex-wrap items-center gap-2">
                        <Text class="text-xs text-foreground">{notice().model.label}</Text>
                        <Badge
                          testID="conv-profile-model-status-badge"
                          variant={notice().status.variant}
                          accessibilityLabel={notice().status.label}
                        >
                          {notice().status.symbol}
                          {notice().status.label}
                        </Badge>
                        <If when={notice().status.key === "signed-out"}>
                          <Button
                            testID="conv-profile-model-signin"
                            variant="link"
                            size="xs"
                            onPress={() => leave(() => openSettings(notice().model.runtime === "pi" ? "agents/pi" : "agents"))}
                          >
                            {t("agents.signInButton")}
                          </Button>
                        </If>
                      </View>
                    </View>
                  )}
                </If>
                <If when={noneSelectable()}>
                  <View testID="conv-profile-no-agent" class="flex-row flex-wrap items-center gap-2">
                    <Text class="text-xs flex-1 text-muted-foreground">{t("profile.noAgent")}</Text>
                    <Button testID="conv-profile-setup-pi" variant="outline" size="sm" onPress={() => leave(() => openSettings("agents/pi"))}>
                      {t("profile.setupPi")}
                    </Button>
                  </View>
                </If>
              </View>
            </Field>
            <Field testID="conv-profile-autonomy">
              <Switch
                testID="conv-profile-autonomy-switch"
                label={t("autonomy.label")}
                checked={autonomy() === "auto"}
                disabled={command.busy()}
                onChange={toggleAutonomy}
              />
            </Field>
          </View>
        </If>
        <If when={tab() === "memory"}>
          <BotMemoryPanel
            botId={props.initial.id}
            creating
            dreaming={dreaming()}
            disabled={command.busy()}
            onDreamingChange={toggleDreaming}
            onDreamingSettings={() => leave(() => openSettings("general"))}
          />
        </If>
        <If when={tab() === "tools"}>
          <View class="gap-4">
            <BotConnectorsPanel
              view={connectors()}
              enabled={connectorEnabled}
              error={connectors.error() === undefined ? null : bridgeErrorText(connectors.error())}
              loading={connectors.loading()}
              disabled={command.busy()}
              onToggle={toggleConnector}
              onRetry={refreshConnectors}
              onManage={() => leave(() => openSettings("connectors"))}
            />
            <BotToolsPanel
              registry={toolsets()}
              selected={selectedToolsets()}
              supported={supportsToolsets()}
              collision={collision()}
              error={toolsets.error() === undefined ? null : bridgeErrorText(toolsets.error())}
              loading={toolsets.loading()}
              disabled={command.busy()}
              onToggle={toggleToolset}
              onRetry={refreshToolsets}
              onManage={() => leave(openMcpSettings)}
            />
            <BotSkillsPicker
              library={skills()}
              selected={selectedSkills()}
              supported={supportsSkills()}
              error={skills.error() === undefined ? null : bridgeErrorText(skills.error())}
              loading={skills.loading()}
              disabled={command.busy()}
              onToggle={toggleSkill}
              onRetry={refreshSkills}
              onLibrary={() => leave(() => openSettings("skills"))}
            />
          </View>
        </If>
      </Scroll>
      <View testID="conv-profile-footer" class="gap-2 border-t border-border px-6 py-3">
        <If when={command.error() !== null}>
          <View role="alert" testID="conv-profile-error">
            <Text class="text-xs text-destructive">{command.error()}</Text>
          </View>
        </If>
        <View class="flex-row flex-wrap items-center gap-2">
          <View class="flex-1" />
          <Button testID="conv-profile-cancel" variant="secondary" disabled={command.busy()} onPress={close}>
            {t("common.cancel")}
          </Button>
          <Button
            testID="conv-profile-save"
            loading={command.busy()}
            disabled={command.busy() || !complete()}
            onPress={() => void save()}
          >
            {t("profile.create")}
          </Button>
        </View>
      </View>
    </Dialog>
  );
}
