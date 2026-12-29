import { Text, View, signal } from "nsh";
import type { ProviderModelView } from "../../../../src/bridge/domains/settings.ts";
import { t } from "../../i18n.ts";
import { bridgeErrorText, errorText } from "../../statusCopy.ts";
import { toBridgeCallError } from "../../bridge.ts";
import { addBotFile, linkBotFolder, openBotSettings, providersView, setThreadModel, threadModel } from "../../store.ts";
import {
  Button, DropdownMenu, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuSub, Icon, Popover, Toggle, ToggleGroup,
} from "../../ui/index.ts";

/** A skill the composer can offer: the library entry's name (what `/` inserts) and its one-line description. */
export interface SkillOption {
  readonly id: string;
  readonly name: string;
  readonly description: string;
}

/** The efforts the composer names in plain words; another token shows as the runtime spells it. */
const EFFORT_WORDS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** 思考深度 in plain words (快 / 标准 / 深入 / 最深 …) for a runtime's effort token. */
export function effortLabel(level: string): string {
  return (EFFORT_WORDS as readonly string[]).includes(level) ? t(`composer.effort.${level}`) : level;
}

/**
 * The models the composer may pick for `botId`'s new threads (ADR-064 D6): those of the harness the Bot's `main` runs on
 * (its coordinator override, else the App default, else the Bot's own model, as the Host chooses it) that can run a
 * thread. A model in another harness would move main's session and cache, so it is never offered here. Only a model the Host
 * can open a thread on is listed: a classified profile (an unclassified one is no thread provider, so picking it would
 * mean auto), switched on for the App and this Bot, admitted on this device now (a Claude.ai tier on an API-key login is
 * not), and not disabled or missing in the AI's own model list.
 */
export function composerChoices(botId: string, botModel: string): { main: ProviderModelView | undefined; models: readonly ProviderModelView[] } {
  const view = providersView();
  if (!view) return { main: undefined, models: [] };
  const configuration = view.configuration;
  const bot = configuration.bots?.[botId];
  const coordinator = bot?.coordinator ?? configuration.coordinator ?? botModel;
  const main = view.models.find((model) => model.id === coordinator);
  if (main === undefined) return { main, models: [] };
  const models = view.models.filter((model) => {
    if (model.runtime !== main.runtime || !model.executor || !model.admitted || model.modelUnavailable !== undefined) return false;
    // As the Host does it: the Bot's overlay over the App's, field by field.
    const overlay = { ...configuration.overlays?.[model.id], ...bot?.overlays?.[model.id] };
    return (model.effective.status === "classified" || overlay.classification !== undefined)
      && overlay.enabled !== false && overlay.unavailable !== true;
  });
  return { main, models };
}

/** A model's name in the picker: the AI's own name for it (e.g. "Opus 5.5"), else its profile id, else the catalog label. */
export function modelName(model: ProviderModelView): string {
  if (model.modelName !== undefined) return model.modelName;
  const id = model.logicalModelId;
  return id === undefined ? model.label : id.charAt(0).toUpperCase() + id.slice(1);
}

/** The plain word beside a model (最强 / 均衡 / 最快), from its profile's relative speed. */
function modelHint(model: ProviderModelView): string | undefined {
  const speed = model.effective.status === "classified" ? model.effective.relativeSpeed?.value : undefined;
  return speed === undefined ? undefined : t(`composer.model.speed.${speed}`);
}

/**
 * The model chip at the composer's bottom right (owner 2026-12-07, board P-Chat): "自动" or the picked model with its
 * 思考深度. Its popover lists 自动 and the models of the Bot's own AI, then the efforts the picked model takes. The pick
 * applies to the threads this Bot opens from now on; threads already running keep theirs.
 */
export function ComposerModelPicker(props: { botId: string; botModel: string; disabled: boolean }) {
  const open = signal(false);
  const failure = signal<string | null>(null);
  const busy = signal(false);
  const choices = () => composerChoices(props.botId, props.botModel);
  const pick = () => threadModel(props.botId);
  const picked = () => {
    const current = pick();
    return current === undefined ? undefined : choices().models.find((model) => model.id === current.model);
  };
  const levels = () => {
    const model = picked();
    return model?.effort === true ? model.effortLevels ?? [] : [];
  };
  const chip = () => {
    const model = picked();
    if (model === undefined) return t("composer.model.auto");
    const effort = pick()?.effort;
    return effort === undefined ? modelName(model) : t("composer.model.chip", { model: modelName(model), effort: effortLabel(effort) });
  };
  const save = async (next: { model: string; effort?: string } | null) => {
    if (busy()) return;
    busy.set(true);
    failure.set(null);
    try {
      await setThreadModel(props.botId, next);
    } catch (error) {
      failure.set(errorText(toBridgeCallError(error).code));
    } finally {
      busy.set(false);
    }
  };
  const Row = (row: { testID: string; label: string; hint?: string; selected: boolean; onPress: () => void }) => (
    <View
      testID={row.testID}
      role="menuitemradio"
      accessible
      focusable
      accessibilityLabel={row.hint === undefined ? row.label : `${row.label}, ${row.hint}`}
      accessibilityState={{ checked: row.selected, disabled: busy() }}
      onPress={busy() ? undefined : row.onPress}
      class={`min-h-9 flex-row items-center gap-2 rounded-md px-2.5 py-1.5 hover:bg-accent ${row.selected ? "bg-accent" : ""}`}
    >
      <Text class="text-sm text-popover-foreground">{row.label}</Text>
      <If when={row.hint}>{(hint) => <Text class="text-sm text-muted-foreground">{hint()}</Text>}</If>
      <View class="flex-1" />
      <If when={row.selected}><Icon name="check" class="text-popover-foreground" /></If>
    </View>
  );
  return (
    <Popover
      testID="conv-model-picker"
      placement="top"
      align="end"
      class="w-80 gap-0 p-1"
      open={open()}
      onOpenChange={(next) => {
        open.set(next);
        // The efforts come from the runtime's model list, which the Host reads in the background: look again on open.
        if (next) providersView.refetch();
      }}
      trigger={
        <Button
          testID="conv-model-chip"
          variant="ghost"
          size="sm"
          disabled={props.disabled}
          accessibilityLabel={t("composer.model.label", { choice: chip() })}
          class="gap-1 px-2 text-muted-foreground"
        >
          <Text class="text-sm text-muted-foreground">{chip()}</Text>
          <Icon name="chevron-down" class="text-muted-foreground" />
        </Button>
      }
    >
      <View class="gap-0.5">
        <Row
          testID="conv-model-auto"
          label={t("composer.model.auto")}
          selected={picked() === undefined}
          onPress={() => void save(null)}
        />
        <Each of={choices().models} key={(model) => model.id}>
          {(model) => (
            <Row
              testID={`conv-model-${model().id}`}
              label={modelName(model())}
              hint={modelHint(model())}
              selected={picked()?.id === model().id}
              onPress={() => void save({ model: model().id })}
            />
          )}
        </Each>
      </View>
      <If when={levels().length > 0}>
        <View testID="conv-model-effort" class="gap-2 border-t border-border mt-1 px-2.5 pt-2.5 pb-1.5">
          <Text class="text-sm text-popover-foreground">{t("composer.effort.title")}</Text>
          <ToggleGroup testID="conv-model-effort-levels">
            <Each of={levels()} key={(level) => level}>
              {(level) => (
                <Toggle
                  testID={`conv-model-effort-${level()}`}
                  size="sm"
                  pressed={pick()?.effort === level()}
                  disabled={busy()}
                  onPressedChange={(pressed) => {
                    const model = picked();
                    if (model !== undefined) void save(pressed ? { model: model.id, effort: level() } : { model: model.id });
                  }}
                >
                  {effortLabel(level())}
                </Toggle>
              )}
            </Each>
          </ToggleGroup>
        </View>
      </If>
      <If when={failure()}>
        {(message) => (
          <View role="alert" testID="conv-model-error" class="px-2.5 pt-1.5">
            <Text class="text-xs text-destructive">{message()}</Text>
          </View>
        )}
      </If>
    </Popover>
  );
}

/**
 * The + at the composer's bottom left (board P-ComposerPlus): put a file or a folder in the Bot's reach, open the Bot's
 * tools, or start the message with one of its skills. What a file or folder adds stays with the Bot (its 文件 tab).
 */
export function ComposerPlusMenu(props: {
  botId: string;
  disabled: boolean;
  skills: readonly SkillOption[] | undefined;
  onOpen: () => void;
  onSkill: (skill: SkillOption) => void;
  onAdded: () => void;
  onError: (message: string) => void;
}) {
  const add = async (kind: "file" | "folder") => {
    try {
      const added = kind === "file" ? await addBotFile(props.botId) : await linkBotFolder(props.botId);
      if (added) props.onAdded();
    } catch (error) {
      props.onError(bridgeErrorText(error));
    }
  };
  return (
    <DropdownMenu
      testID="conv-plus-menu"
      align="start"
      placement="top"
      onOpenChange={(open) => {
        if (open) props.onOpen();
      }}
      trigger={
        <Button testID="conv-composer-plus" variant="ghost" size="icon-sm" disabled={props.disabled} accessibilityLabel={t("composer.plus.label")}>
          <Icon name="plus" class="text-muted-foreground" />
        </Button>
      }
    >
      <DropdownMenuItem testID="conv-plus-file" icon="file-text" onSelect={() => void add("file")}>
        {t("composer.plus.file")}
      </DropdownMenuItem>
      <DropdownMenuItem testID="conv-plus-folder" icon="folder-open" onSelect={() => void add("folder")}>
        {t("composer.plus.folder")}
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem testID="conv-plus-tools" icon="wrench" onSelect={() => openBotSettings(props.botId, "tools")}>
        {t("composer.plus.tools")}
      </DropdownMenuItem>
      <DropdownMenuSub testID="conv-plus-skills" icon="sparkles" label={t("composer.plus.skills")}>
        <If
          when={(props.skills?.length ?? 0) > 0}
          else={
            <DropdownMenuItem testID="conv-plus-skills-add" onSelect={() => openBotSettings(props.botId, "tools")}>
              {props.skills === undefined ? t("composer.skills.loading") : t("composer.skills.add")}
            </DropdownMenuItem>
          }
        >
          <Each of={props.skills ?? []} key={(skill) => skill.id}>
            {(skill) => (
              <DropdownMenuItem testID={`conv-plus-skill-${skill().id}`} description={skill().description || undefined} onSelect={() => props.onSkill(skill())}>
                {skill().name}
              </DropdownMenuItem>
            )}
          </Each>
        </If>
      </DropdownMenuSub>
    </DropdownMenu>
  );
}
