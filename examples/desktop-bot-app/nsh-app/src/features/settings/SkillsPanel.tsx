import { cleanup, type JSX, Text, View, type ViewRef } from "nsh";
import type { SkillBot, SkillsLibraryView, SkillsMutationResult } from "../../../../src/host/settings/types.ts";
import { formattingLocale, t } from "../../i18n.ts";
import { Section, settingsLook } from "./SettingsLayout.tsx";
import { Badge, type BadgeVariant, Button, Card, Dialog, DialogFooter, DialogHeader, DialogTitle, Field, FieldLabel, Icon, Input, Spinner, cn } from "../../ui/index.ts";

export type Skill = SkillsLibraryView["skills"][number];
export type SkillsFailure = string | Exclude<SkillsMutationResult, { readonly ok: true }>;

export interface SkillsPanelProps {
  /** The last list that was read. Without a list, the panel is loading until `failure` is set. */
  library: SkillsLibraryView | undefined;
  /** The one action that is running. `add` and `locate` cover the folder picker and the Host's change. */
  running: "add" | "locate" | "reload" | "remove" | null;
  /** The Host's refusal, or an error text that is already in the app language. */
  failure: SkillsFailure | null;
  agents: readonly { readonly id: string; readonly name: string; readonly takesBotSkills: boolean }[];
  /** The picked folder and the id the owner types for it; null while no folder is picked. */
  addDraft: { readonly path: string; readonly id: string } | null;
  /** The entry as it was when the owner opened Remove; the dialog shows only this one. */
  removing: Skill | null;
  /** The owner opens the native folder picker. */
  onAddFolder: () => void;
  onAddIdChange: (id: string) => void;
  onConfirmAdd: () => void;
  onCancelAdd: () => void;
  onReload: () => void;
  onRemove: (skill: Skill) => void;
  /** #2704: the owner picks the folder a saved folder skill moved to; its id and the Bots that use it stay. */
  onLocate: (skill: Skill) => void;
  onConfirmRemove: () => void;
  onCancelRemove: () => void;
  /** What sits between the page intro and the library: the import banner and the catalog. */
  discover?: JSX.Element;
}

type StatusKey = "found" | "verified" | "missing" | "invalid";

/** StatusGlyphs: a usable skill is quiet; only a skill that blocks its Bots is coloured (DESIGN.md §17). */
const STATUS_BADGE = {
  found: { variant: "ghost", symbol: "✓" },
  verified: { variant: "ghost", symbol: "✓" },
  missing: { variant: "destructive", symbol: "▲" },
  invalid: { variant: "destructive", symbol: "✕" },
} as const satisfies Record<StatusKey, { variant: BadgeVariant; symbol: string }>;

const isFolder = (skill: Skill) => "path" in skill.source;

/** The last part of a picked folder's path: the name the person just chose, never the whole path. */
const folderName = (path: string) => path.split(/[\\/]/).filter((part) => part !== "").at(-1) ?? path;

/** A usable folder was found; a usable pack was verified against its recorded content. */
function statusKey(skill: Skill): StatusKey {
  if (skill.status === "verified") return isFolder(skill) ? "found" : "verified";
  return skill.status === "missing" && isFolder(skill) ? "missing" : "invalid";
}

const botNames = (bots: readonly SkillBot[]) => bots.map(({ name }) => name).join(", ");

function usageLine(skill: Skill): string {
  if (skill.usedByBots.length === 0) return t("skills.unused");
  return t("skills.usedBy", { bots: botNames(skill.usedByBots) });
}

function failureText(failure: SkillsFailure): string {
  if (typeof failure === "string") return failure;
  switch (failure.code) {
    case "skill_in_use":
      return t("skills.refusal.skill_in_use", { bots: botNames(failure.bots) });
    // A name is taken whether the user or a plugin saved it; a plugin's own rows are not in this list.
    case "skill_owned_by_plugin":
      return t("skills.refusal.skill_already_saved");
    case "skill_already_saved":
    case "skill_library_full":
    case "skill_library_revision_conflict":
      return t(`skills.refusal.${failure.code}`);
    default:
      return t("skills.refusal.check");
  }
}

/**
 * One library entry: name, which Bots use it, and its status. The library rows add Remove; the Remove dialog shows the
 * entry alone.
 */
function SkillRow(props: {
  skill: Skill;
  testID: string;
  removeDisabled?: boolean;
  onRemove?: (restoreFocus: () => void) => void;
  onLocate?: () => void;
}) {
  const key = () => statusKey(props.skill);
  const badge = () => STATUS_BADGE[key()];
  const blocked = () => props.skill.status !== "verified" && props.skill.usedByBots.length > 0;
  // A folder skill that no longer verifies can be pointed at the folder it moved to.
  const locatable = () => props.onLocate !== undefined && props.skill.status !== "verified" && isFolder(props.skill);
  let removeButton: ViewRef | undefined;
  cleanup(() => {
    removeButton = undefined;
  });
  return (
    <View testID={props.testID} class={props.onRemove === undefined ? "gap-2 px-4 py-3" : settingsLook.row}>
      <View class="flex-row flex-wrap items-center gap-3">
        <View class="flex-1 min-w-40 gap-0.5">
          <Text class="text-sm font-medium text-foreground">{props.skill.id}</Text>
          <Text class={cn("text-xs", blocked() ? "text-destructive" : "text-muted-foreground")}>{usageLine(props.skill)}</Text>
        </View>
        <View class="shrink-0">
          <Badge
            testID={`${props.testID}-status`}
            variant={badge().variant}
            accessibilityLabel={t(`skills.status.${key()}`)}
          >
            {badge().symbol}
            {t(`skills.status.${key()}`)}
          </Badge>
        </View>
        <If when={locatable()}>
          <Button
            testID={`${props.testID}-locate`}
            size="sm"
            variant="outline"
            disabled={props.removeDisabled}
            accessibilityLabel={t("skills.locateNamed", { id: props.skill.id })}
            onPress={() => props.onLocate?.()}
          >
            <Icon name="folder-search" />
            {t("skills.locate")}
          </Button>
        </If>
        <If when={props.onRemove !== undefined}>
          <Button
            testID={`${props.testID}-remove`}
            size="sm"
            variant="ghost"
            disabled={props.removeDisabled}
            accessibilityLabel={t("skills.removeNamed", { id: props.skill.id })}
            ref={(node) => {
              removeButton = node;
            }}
            onPress={() => props.onRemove?.(() => removeButton?.focus())}
          >
            {t("skills.remove")}
          </Button>
        </If>
      </View>
    </View>
  );
}

/** One quiet line naming the AIs that can't use Bot skills yet; nothing when every AI can. */
function AgentsNote(props: Pick<SkillsPanelProps, "agents">) {
  const cant = () => props.agents.filter((agent) => !agent.takesBotSkills).map(({ name }) => name);
  return (
    <If when={cant().length > 0}>
      <Text testID="skills-agents" class="text-xs text-muted-foreground">
        {t("skills.agentsCant", { names: new Intl.ListFormat(formattingLocale(), { style: "short", type: "conjunction" }).format(cant()) })}
      </Text>
    </If>
  );
}

function AddDraft(props: Pick<SkillsPanelProps, "running" | "onAddIdChange" | "onConfirmAdd" | "onCancelAdd"> & {
  draft: NonNullable<SkillsPanelProps["addDraft"]>;
}) {
  return (
    <Card size="sm" testID="skills-add-draft" class="gap-3">
      <View selectable>
        <Text class="text-xs text-muted-foreground">{t("skills.folderNamed", { name: folderName(props.draft.path) })}</Text>
      </View>
      <Field>
        <FieldLabel>{t("skills.id")}</FieldLabel>
        <Input
          testID="skills-add-id"
          autoCorrect={false}
          value={props.draft.id}
          disabled={props.running !== null}
          accessibilityLabel={t("skills.id")}
          onChange={({ value }) => props.onAddIdChange(value)}
        />
      </Field>
      <View class="flex-row items-center gap-2">
        <Button
          testID="skills-add-confirm"
          size="sm"
          loading={props.running === "add"}
          disabled={props.running !== null}
          onPress={props.onConfirmAdd}
        >
          {t("skills.addConfirm")}
        </Button>
        <Button testID="skills-add-cancel" size="sm" variant="ghost" disabled={props.running !== null} onPress={props.onCancelAdd}>
          {t("common.cancel")}
        </Button>
      </View>
    </Card>
  );
}

/**
 * Settings › Tools library (Settings-Skills board): the catalog, the added skills, then the AIs that can't use them yet. The owner reads
 * the library, runs the actions and keeps their state, and calls `loadSkillsTranslations()` first. The panel keeps no
 * state. Folders and packs share one Library; the desktop serves no packs, so a pack shows only once one is saved
 * (joint decision 7335695882). A skill's check result stays under its Technical details.
 */
export function SkillsPanel(props: SkillsPanelProps) {
  // A plugin's skills are in its own row.
  const skills = () => (props.library?.skills ?? []).filter((skill) => skill.plugin === undefined);
  const loading = () => props.library === undefined && props.failure === null;
  let keepRemoveButton: ViewRef | undefined;
  let restoreRemoveFocus: (() => void) | undefined;
  cleanup(() => {
    keepRemoveButton = undefined;
    restoreRemoveFocus = undefined;
  });
  const requestRemove = (skill: Skill, restoreFocus: () => void) => {
    restoreRemoveFocus = restoreFocus;
    props.onRemove(skill);
  };

  return (
    <View testID="settings-skills-card" class="gap-6">
      {props.discover}
      <Section
        testID="skills-library"
        kind="bare"
        title={t("skills.library")}
        trailing={
          <View class="flex-row items-center gap-1">
            <Button
              testID="skills-reload"
              size="sm"
              variant="ghost"
              loading={props.running === "reload"}
              disabled={props.running !== null || loading()}
              onPress={props.onReload}
            >
              {t("skills.reload")}
            </Button>
            <Button
              testID="skills-add"
              size="sm"
              variant="outline"
              loading={props.running === "add"}
              disabled={props.running !== null || props.library === undefined || props.addDraft !== null}
              onPress={props.onAddFolder}
            >
              {t("skills.add")}
            </Button>
          </View>
        }
      >
        <If when={loading()}><Spinner label={t("skills.loading")} /></If>
        <If when={props.failure}>
          {(failure) => (
            <View testID="skills-error" role="alert">
              <Text class="text-sm text-destructive">{failureText(failure())}</Text>
            </View>
          )}
        </If>
        <If when={props.addDraft}>
          {(draft) => (
            <AddDraft
              draft={draft()}
              running={props.running}
              onAddIdChange={props.onAddIdChange}
              onConfirmAdd={props.onConfirmAdd}
              onCancelAdd={props.onCancelAdd}
            />
          )}
        </If>
        <If when={props.library}>
          <If
            when={skills().length > 0}
            else={
              <View class={settingsLook.group}>
                <View class={cn("flex-row items-center", settingsLook.row)}>
                  <Text class="flex-1 min-w-0 text-sm text-muted-foreground">{t("skills.empty")}</Text>
                </View>
              </View>
            }
          >
            <View role="list" accessibilityLabel={t("skills.library")} class={settingsLook.group}>
              <Each of={skills()} key={(skill) => skill.id}>
                {(skill) => (
                  <SkillRow
                    skill={skill()}
                    testID={`skill-${skill().id}`}
                    removeDisabled={props.running !== null}
                    onRemove={(restoreFocus) => requestRemove(skill(), restoreFocus)}
                    onLocate={() => props.onLocate(skill())}
                  />
                )}
              </Each>
            </View>
          </If>
        </If>
      </Section>
      <AgentsNote agents={props.agents} />
      <Dialog
        testID="skills-remove-dialog"
        role="alertdialog"
        open={props.removing !== null}
        onOpenChange={(open) => {
          if (!open && props.running !== "remove") props.onCancelRemove();
        }}
        initialFocusRef={() => keepRemoveButton}
        onReturnFocus={() => {
          const restore = restoreRemoveFocus;
          restoreRemoveFocus = undefined;
          restore?.();
        }}
      >
        <DialogHeader>
          <DialogTitle>{t("skills.removeTitle")}</DialogTitle>
        </DialogHeader>
        <If when={props.removing}>
          {(skill) => <SkillRow skill={skill()} testID="skills-remove-entry" />}
        </If>
        <DialogFooter>
          <View class="flex-row flex-wrap items-center gap-2">
            <Button
              testID="skills-remove-keep"
              variant="outline"
              disabled={props.running === "remove"}
              ref={(node) => {
                keepRemoveButton = node;
              }}
              onPress={props.onCancelRemove}
            >
              {t("skills.keep")}
            </Button>
            <Button
              testID="skills-remove-confirm"
              variant="destructive"
              loading={props.running === "remove"}
              disabled={props.running === "remove"}
              onPress={props.onConfirmRemove}
            >
              {t("skills.remove")}
            </Button>
          </View>
        </DialogFooter>
      </Dialog>
    </View>
  );
}
