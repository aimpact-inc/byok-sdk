import { cleanup, computed, effect, resource, Scroll, signal, Text, untracked, View, type ViewRef } from "nsh";
import { collidingMcpToolsetServerName } from "@byok-sdk/wire/constants";
import type { BotConnectorView } from "../../../../src/bridge/domains/bot.ts";
import type { PluginView } from "../../../../src/bridge/domains/plugins.ts";
import type { ModelChoice } from "../../../../src/host/conversation/catalog.ts";
import type { BotView } from "../../../../src/host/conversation/view.ts";
import { t } from "../../i18n.ts";
import { bridgeErrorText, errorText } from "../../statusCopy.ts";
import {
  archiveBot, botMemory, botSettingsSection, closeBotSettings, hostReady, openMcpSettings, openSettings, readBotAutonomy,
  readBotConnectors, readDevice, readPlugins, readSkills, readToolsets, saveBot, setBotAutonomy, setBotConnector, setBotDreaming,
  setBotSettingsSection, type BotSettingsSection, type TidyNight,
} from "../../store.ts";
import { toBridgeCallError } from "../../bridge.ts";
import { ArchiveBotDialog } from "./ArchiveBotDialog.tsx";
import { agentPickerItems, choiceAvailability } from "./availability.ts";
import { BotConnectorsPanel } from "./BotConnectorsPanel.tsx";
import { BotMemoryPanel } from "./BotMemoryPanel.tsx";
import { BotResourcesPanel } from "./BotResourcesPanel.tsx";
import { BotSkillsPicker } from "./BotSkillsPicker.tsx";
import { BotPluginsPanel, selectPlugin } from "./BotPluginsPanel.tsx";
import { BotToolsPanel } from "./BotToolsPanel.tsx";
import { fillComposer } from "./messageActions.ts";
import {
  Badge, Button, Field, FieldLabel, Input, Select, type SelectOption, Switch, Tabs, TabsList, TabsTrigger,
  Textarea,
} from "../../ui/index.ts";

/** How long typing rests before the name, role or persona is saved. */
export const TEXT_SAVE_DELAY_MS = 800;

/** What a Bot's settings save: the profile fields, with selections sent only when they changed. */
interface Saved {
  readonly name: string;
  readonly role: string;
  readonly persona: string;
  readonly model: string;
  readonly toolsets: readonly string[];
  readonly skills: readonly string[];
}

const fromBot = (bot: BotView): Saved => ({
  name: bot.name,
  role: bot.role,
  persona: bot.persona,
  model: bot.model,
  toolsets: bot.toolsets ?? [],
  skills: bot.skills ?? [],
});

type SaveState = { readonly kind: "idle" | "saving" | "saved" } | { readonly kind: "failed"; readonly message: string };

/**
 * A Bot's settings as a right-panel tab (owner 2026-12-07, board P-EditBot): 资料 / 工具 / 记忆 / 文件, every change saved
 * as it is made, no Done. Switches, pickers and selections save at once; typing saves once it rests
 * ({@link TEXT_SAVE_DELAY_MS}) and when the tab closes or the Bot changes. A required field left empty is not saved and
 * says so. Archive sits at the end of 资料 and asks once more. A new Bot is still made in the New Bot dialog.
 */
export function BotSettingsPane(props: { bot: BotView; models: readonly ModelChoice[] }) {
  const botId = props.bot.id;
  // The values as last saved (or read), and the values on screen: they differ while typing rests.
  const saved = signal<Saved>(fromBot(props.bot));
  const draft = signal<Saved>(fromBot(props.bot));
  const state = signal<SaveState>({ kind: "idle" });
  let mounted = true;
  let textTimer: ReturnType<typeof setTimeout> | undefined;
  let queue: Promise<void> = Promise.resolve();

  const describe = (error: unknown): string => {
    const failure = toBridgeCallError(error);
    return failure.message.startsWith("connector_not_connected") ? t("connectors.notConnectedError") : errorText(failure.code);
  };

  /** Runs saves one after another, so a later change never lands before an earlier one. */
  const enqueue = (run: () => Promise<void>): Promise<void> => {
    queue = queue.then(async () => {
      if (mounted) state.set({ kind: "saving" });
      try {
        await run();
        if (mounted) state.set({ kind: "saved" });
      } catch (error) {
        if (mounted) state.set({ kind: "failed", message: describe(error) });
        throw error;
      }
    }).catch(() => undefined);
    return queue;
  };

  const missing = (value: Saved) => value.name.trim() === "" || value.role.trim() === "";

  /**
   * Saves `patch` over the profile as last saved when the save runs, not when it was asked for, so a queued change never
   * puts back a field that an earlier save in the queue changed, and a patch equal to what is saved by then sends nothing.
   * `selection` carries the library revision of a changed toolset or skill selection. Name and role in `saved` are always
   * the last valid ones, so a switch or picker saves while a required field is being retyped. `onFailed` runs when the
   * Host refuses or the call fails.
   */
  const saveProfile = (
    patch: Partial<Saved>,
    selection: { toolsets?: string; skills?: string } = {},
    onFailed?: () => void,
  ) => enqueue(async () => {
    const last = untracked(saved);
    const next = { ...last, ...patch };
    const changed = (Object.keys(patch) as (keyof Saved)[])
      .some((key) => JSON.stringify(next[key]) !== JSON.stringify(last[key]));
    if (!changed) return;
    try {
      await saveBot({
        id: botId,
        name: next.name,
        role: next.role,
        persona: next.persona,
        model: next.model,
        ...(selection.toolsets === undefined ? {} : { toolsets: next.toolsets, toolsetsRevision: selection.toolsets }),
        ...(selection.skills === undefined ? {} : { skills: next.skills, skillsRevision: selection.skills }),
      });
    } catch (error) {
      onFailed?.();
      throw error;
    }
    saved.set(next);
  });

  // The text last handed to the queue: typing is queued only when it differs, and whether it is sent is decided when
  // the save runs (above). A failed text save forgets it, so the next flush tries the typed text again.
  type TextFields = Pick<Saved, "name" | "role" | "persona">;
  const textOf = (value: Saved): TextFields => ({ name: value.name, role: value.role, persona: value.persona });
  let queuedText: TextFields = textOf(fromBot(props.bot));
  const flushText = () => {
    clearTimeout(textTimer);
    textTimer = undefined;
    const next = untracked(draft);
    if (missing(next)) return;
    const text = textOf(next);
    if (text.name === queuedText.name && text.role === queuedText.role && text.persona === queuedText.persona) return;
    queuedText = text;
    void saveProfile(text, {}, () => {
      queuedText = textOf(untracked(saved));
    });
  };
  const editText = (patch: Partial<Pick<Saved, "name" | "role" | "persona">>) => {
    draft.update((current) => ({ ...current, ...patch }));
    clearTimeout(textTimer);
    textTimer = setTimeout(flushText, TEXT_SAVE_DELAY_MS);
  };
  cleanup(() => {
    flushText();
    mounted = false;
  });

  // The agent picker, as New Bot's: grouped by agent, Pi's keys profiles under Pi; a runtime not installed is left out.
  // Check again re-reads it with a sign-in check (`checkAuth`), consumed once.
  const deviceReads = signal(0);
  let pendingCheckAuth = false;
  const device = resource(() => (hostReady() ? deviceReads() : false), () => {
    const checkAuth = pendingCheckAuth;
    pendingCheckAuth = false;
    return readDevice(checkAuth ? { checkAuth: true } : undefined);
  });
  const checkAgain = () => {
    pendingCheckAuth = true;
    deviceReads.update((n) => n + 1);
  };
  const availability = (model: ModelChoice) => choiceAvailability(model, device()?.runtimes);
  const agentItems = (): SelectOption[] => agentPickerItems(props.models, device()?.runtimes, draft().model, draft().model);
  const selectedModel = () => props.models.find((model) => model.id === draft().model);
  const selectedNotice = () => {
    const model = selectedModel();
    if (model === undefined || device() === undefined) return undefined;
    const { status, selectable } = availability(model);
    return status === null || selectable ? undefined : { model, status };
  };
  const chooseModel = (value: string | null) => {
    if (value === null || value === untracked(draft).model) return;
    draft.update((current) => ({ ...current, model: value }));
    void saveProfile({ model: value });
  };

  // Act on its own (#1229), read once; a change is sent at once.
  const autonomy = resource(() => (hostReady() ? botId : false), async (id) => (await readBotAutonomy(id)).autonomy);
  const toggleAutonomy = (checked: boolean) => {
    const next = checked ? "auto" : "observe";
    autonomy.mutate(next);
    void enqueue(() => setBotAutonomy(botId, next));
  };

  // Tools: connectors, toolsets and skills are read when 工具 first shows; each switch is sent at once.
  const toolsShown = computed(() => botSettingsSection() === "tools");
  const connectors = resource(() => (hostReady() && toolsShown() ? botId : false), (id) => readBotConnectors(id));
  const toggleConnector = (id: BotConnectorView["id"], enabled: boolean) => {
    void enqueue(async () => {
      const view = await setBotConnector(botId, id, enabled);
      if (mounted) connectors.mutate(view);
    });
  };
  const enabledConnector = (id: BotConnectorView["id"]) =>
    connectors()?.connectors.find((connector) => connector.id === id)?.enabled ?? false;

  const toolsets = resource(() => (hostReady() && toolsShown() ? botId : false), () => readToolsets());
  const collision = computed(() => collidingMcpToolsetServerName((toolsets()?.toolsets ?? [])
    .filter(({ id }) => draft().toolsets.includes(id)).map(({ servers }) => servers.map(({ name }) => name))));
  const toggleToolset = (id: string, checked: boolean) => {
    const registry = untracked(toolsets);
    if (registry === undefined) return;
    const selection = new Set(untracked(draft).toolsets);
    if (checked) selection.add(id);
    else selection.delete(id);
    const ids = [...selection].sort();
    draft.update((current) => ({ ...current, toolsets: ids }));
    if (untracked(collision) !== undefined) return;
    void saveProfile({ toolsets: ids }, { toolsets: registry.revision }).then(() => {
      if (untracked(state).kind === "failed") toolsets.refetch();
    });
  };

  const skills = resource(() => (hostReady() && toolsShown() ? botId : false), () => readSkills());
  const toggleSkill = (id: string, checked: boolean) => {
    const library = untracked(skills);
    if (library === undefined) return;
    const selection = new Set(untracked(draft).skills);
    if (checked) selection.add(id);
    else selection.delete(id);
    const ids = [...selection].sort();
    draft.update((current) => ({ ...current, skills: ids }));
    void saveProfile({ skills: ids }, { skills: library.revision }).then(() => {
      if (untracked(state).kind === "failed") skills.refetch();
    });
  };

  const plugins = resource(() => (hostReady() && toolsShown() ? botId : false), () => readPlugins());
  const togglePlugin = (plugin: PluginView, on: boolean) => {
    const registry = untracked(toolsets), library = untracked(skills), model = untracked(selectedModel);
    if (registry === undefined || library === undefined) return;
    const { toolsets: ownToolsets, skills: ownSkills } = untracked(draft);
    const next = selectPlugin(plugin, on, { toolsets: ownToolsets, skills: ownSkills },
      { toolsets: model?.mcpToolsets === true, skills: model?.skills === true });
    draft.update((current) => ({ ...current, ...next }));
    if (untracked(collision) !== undefined) return;
    void saveProfile(next, { toolsets: registry.revision, skills: library.revision }).then(() => {
      if (untracked(state).kind !== "failed") return;
      toolsets.refetch();
      skills.refetch();
    });
  };

  // When the Bot tidies its memory. The picked value shows until the Host has answered. Turning it off sends the time
  // too, and the Host keeps it.
  const pickedNight = signal<{ readonly night: TidyNight | null } | null>(null);
  const night = (): TidyNight | null | undefined => {
    const picked = pickedNight();
    if (picked !== null) return picked.night;
    const read = botMemory();
    return read?.botId === botId ? read.memory.schedule : undefined;
  };
  const changeNight = (next: TidyNight | null) => {
    const time = next ?? untracked(night);
    if (!time) return;
    const picked = { night: next };
    pickedNight.set(picked);
    void enqueue(() => setBotDreaming(botId, next !== null, time)).then(() => {
      if (untracked(pickedNight) === picked) pickedNight.set(null);
    });
  };

  // A switch that failed shows the saved value again, so the screen never claims a change the Host refused.
  effect(() => {
    if (state().kind !== "failed") return;
    untracked(() => {
      const last = saved();
      draft.update((current) => ({ ...current, model: last.model, toolsets: last.toolsets, skills: last.skills }));
      autonomy.refetch();
      if (connectors() !== undefined) connectors.refetch();
    });
  });

  const confirmArchive = signal(false);
  const archiving = signal(false);
  const archiveError = signal<string | null>(null);
  let archiveButton: ViewRef | undefined;
  const archive = async () => {
    archiving.set(true);
    archiveError.set(null);
    try {
      await archiveBot(botId);
      if (!mounted) return;
      confirmArchive.set(false);
      closeBotSettings();
    } catch (error) {
      if (mounted) archiveError.set(describe(error));
    } finally {
      if (mounted) archiving.set(false);
    }
  };

  const section = (): BotSettingsSection => botSettingsSection();
  const chooseSection = (value: string) => {
    flushText();
    setBotSettingsSection(value as BotSettingsSection);
  };

  return (
    <View testID="bot-settings" class="flex-1">
      <View class="gap-2 px-4 pt-3 pb-2">
        <Tabs value={section()} onValueChange={chooseSection}>
          <TabsList testID="bot-settings-tabs" accessibilityLabel={t("botSettings.sections")} class="self-start">
            <TabsTrigger testID="bot-settings-tab-profile" value="profile">{t("botSettings.profile")}</TabsTrigger>
            <TabsTrigger testID="bot-settings-tab-tools" value="tools">{t("botSettings.tools")}</TabsTrigger>
            <TabsTrigger testID="bot-settings-tab-memory" value="memory">{t("botSettings.memory")}</TabsTrigger>
            <TabsTrigger testID="bot-settings-tab-files" value="files">{t("botSettings.files")}</TabsTrigger>
          </TabsList>
        </Tabs>
      </View>
      <Scroll testID="bot-settings-body" class="flex-1" contentClass="gap-4 px-4 pt-1 pb-6">
        <If when={section() === "profile"}>
          <View class="gap-4">
            <Field>
              <FieldLabel required>{t("profile.name")}</FieldLabel>
              <Input
                testID="bot-settings-name"
                accessibilityLabel={t("profile.name")}
                placeholder={t("profile.namePlaceholder")}
                value={draft().name}
                onChange={(event) => editText({ name: event.value })}
              />
              <If when={draft().name.trim() === ""}>
                <Text class="text-xs text-destructive">{t("botSettings.required")}</Text>
              </If>
            </Field>
            <Field>
              <FieldLabel required>{t("profile.role")}</FieldLabel>
              <Input
                testID="bot-settings-role"
                accessibilityLabel={t("profile.role")}
                placeholder={t("profile.rolePlaceholder")}
                value={draft().role}
                onChange={(event) => editText({ role: event.value })}
              />
              <If when={draft().role.trim() === ""}>
                <Text class="text-xs text-destructive">{t("botSettings.required")}</Text>
              </If>
            </Field>
            <Field>
              <FieldLabel>{t("profile.persona")}</FieldLabel>
              <Textarea
                testID="bot-settings-persona"
                accessibilityLabel={t("profile.persona")}
                placeholder={t("profile.personaPlaceholder")}
                value={draft().persona}
                onChange={(event) => editText({ persona: event.value })}
              />
            </Field>
            <Field>
              <FieldLabel>{t("profile.agent")}</FieldLabel>
              {/* Check again moves under the picker once the panel is too narrow for both (360 pt at 1200 pt, #3020),
                  so the picker keeps room for its "AI › model · status" line. */}
              <View class="flex-row flex-wrap items-center gap-2">
                <View class="flex-1 min-w-64">
                  <Select
                    testID="bot-settings-model"
                    accessibilityLabel={t("profile.agent")}
                    items={agentItems()}
                    value={draft().model}
                    onValueChange={chooseModel}
                  />
                </View>
                <Button
                  testID="bot-settings-check-again"
                  variant="outline"
                  size="sm"
                  loading={device.loading()}
                  disabled={!hostReady() || device.loading()}
                  onPress={checkAgain}
                >
                  {t("common.checkAgain")}
                </Button>
              </View>
              <If when={device.error()}>
                {(error) => (
                  <View role="alert" testID="bot-settings-agents-error">
                    <Text class="text-xs text-destructive">{t("settings.agentsError", { error: bridgeErrorText(error()) })}</Text>
                  </View>
                )}
              </If>
              <If when={selectedNotice()}>
                {(notice) => (
                  <View testID="bot-settings-model-status" class="flex-row flex-wrap items-center gap-2">
                    <Badge
                      testID="bot-settings-model-status-badge"
                      variant={notice().status.variant}
                      accessibilityLabel={notice().status.label}
                      class="self-start"
                    >
                      {notice().status.symbol}
                      {notice().status.label}
                    </Badge>
                    <If when={notice().status.key === "signed-out"}>
                      <Button
                        testID="bot-settings-model-signin"
                        variant="link"
                        size="xs"
                        onPress={() => openSettings(notice().model.runtime === "pi" ? "agents/pi" : "agents")}
                      >
                        {t("agents.signInButton")}
                      </Button>
                    </If>
                  </View>
                )}
              </If>
            </Field>
            <Field testID="bot-settings-autonomy">
              <Switch
                testID="bot-settings-autonomy-switch"
                label={t("autonomy.label")}
                checked={autonomy() === "auto"}
                disabled={autonomy() === undefined}
                onChange={toggleAutonomy}
              />
              <If when={autonomy.error()}>
                {(error) => (
                  <Text role="alert" class="text-xs text-destructive">{t("autonomy.unavailable", { error: bridgeErrorText(error()) })}</Text>
                )}
              </If>
            </Field>
            <Field testID="bot-settings-reminders">
              <FieldLabel>{t("reminders.title")}</FieldLabel>
              <View class="flex-row items-center gap-3">
                <Text class="flex-1 text-sm text-foreground">{t("reminders.brief.title")}</Text>
                <Button
                  testID="bot-settings-brief"
                  size="sm"
                  variant="outline"
                  onPress={() => fillComposer({ botId, threadId: props.bot.mainThreadId, text: t("reminders.brief.prompt") })}
                >
                  {t("reminders.brief.set")}
                </Button>
              </View>
            </Field>
            <View class="flex-row border-t border-border pt-4">
              <Button
                testID="bot-settings-archive"
                variant="ghost"
                disabled={archiving()}
                ref={(node) => {
                  archiveButton = node;
                }}
                onPress={() => confirmArchive.set(true)}
              >
                {t("profile.archiveAction")}
              </Button>
            </View>
          </View>
        </If>
        <If when={section() === "tools"}>
          <View class="gap-4">
            <BotPluginsPanel
              plugins={plugins()?.plugins ?? []}
              selection={draft()}
              disabled={state().kind === "saving" || toolsets() === undefined || skills() === undefined}
              onToggle={togglePlugin}
              onManage={() => openSettings("skills")}
            />
            <BotConnectorsPanel
              view={connectors()}
              enabled={enabledConnector}
              error={connectors.error() === undefined ? null : bridgeErrorText(connectors.error())}
              loading={connectors.loading()}
              disabled={state().kind === "saving"}
              onToggle={toggleConnector}
              onRetry={() => connectors.refetch()}
              onManage={() => openSettings("connectors")}
            />
            <BotToolsPanel
              registry={toolsets()}
              selected={draft().toolsets}
              supported={selectedModel()?.mcpToolsets === true}
              collision={collision()}
              error={toolsets.error() === undefined ? null : bridgeErrorText(toolsets.error())}
              loading={toolsets.loading()}
              disabled={state().kind === "saving"}
              onToggle={toggleToolset}
              onRetry={() => toolsets.refetch()}
              onManage={openMcpSettings}
            />
            <BotSkillsPicker
              library={skills()}
              selected={draft().skills}
              supported={selectedModel()?.skills === true}
              error={skills.error() === undefined ? null : bridgeErrorText(skills.error())}
              loading={skills.loading()}
              disabled={state().kind === "saving"}
              onToggle={toggleSkill}
              onRetry={() => skills.refetch()}
              onLibrary={() => openSettings("skills")}
            />
          </View>
        </If>
        <If when={section() === "memory"}>
          <BotMemoryPanel
            botId={botId}
            creating={false}
            night={night()}
            disabled={state().kind === "saving"}
            onNightChange={changeNight}
            onDreamingSettings={() => openSettings("general")}
          />
        </If>
        <If when={section() === "files"}>
          <BotResourcesPanel botId={botId} disabled={false} />
        </If>
        <View testID="bot-settings-state" accessibilityLiveRegion="polite">
          <Text class={state().kind === "failed" ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>
            {(() => {
              const current = state();
              if (current.kind === "failed") return t("botSettings.failed", { error: current.message });
              if (current.kind === "saving") return t("botSettings.saving");
              if (current.kind === "saved") return t("botSettings.saved");
              return "";
            })()}
          </Text>
        </View>
      </Scroll>
      <ArchiveBotDialog
        idPrefix="bot-settings-archive"
        open={confirmArchive()}
        busy={archiving()}
        error={archiveError()}
        onKeep={() => confirmArchive.set(false)}
        onConfirm={() => void archive()}
        returnFocus={() => archiveButton}
      />
    </View>
  );
}
